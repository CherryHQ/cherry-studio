import { Check, ChevronDown, Copy, Folder, X } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginScopeProvider, type UiPluginRegistry, useUiPluginRegistrySnapshot } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceInlineStatusSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { uiPluginRegistry, usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'
import type { WorkspaceEnvironmentProgress } from '@shared/ipc/schemas/agent'

const logger = loggerService.withContext('WorkspaceEnvironmentAction')

export const WORKSPACE_ENVIRONMENT_CANCELLED_CODE = 'WORKSPACE_ENVIRONMENT_CANCELLED'

export interface ProvisionerInfo {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
}

export interface PendingEnvironmentProvision {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
  readonly options: unknown
}

export interface WorkspaceEnvironmentBarData {
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly provisioners: readonly ProvisionerInfo[]
  readonly environments: readonly AgentWorkspaceEnvironmentEntity[]
  readonly refresh: () => void
}

interface WorkspaceEnvironmentFetchState {
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly provisioners: readonly ProvisionerInfo[]
  readonly environments: readonly AgentWorkspaceEnvironmentEntity[]
}

const EMPTY_FETCH_STATE: WorkspaceEnvironmentFetchState = {
  workspaceId: null,
  workspacePath: null,
  provisioners: [],
  environments: []
}

export function getUserWorkspaceId(
  session: Pick<AgentSessionEntity, 'workspaceId'> & { readonly workspace?: AgentSessionEntity['workspace'] | null }
): string | null {
  return session.workspace?.type === 'user' && session.workspaceId ? session.workspaceId : null
}

export function useWorkspaceEnvironmentBarData(
  workspaceId: string | null,
  registry: UiPluginRegistry = uiPluginRegistry
): WorkspaceEnvironmentBarData {
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const [state, setState] = useState<WorkspaceEnvironmentFetchState>(EMPTY_FETCH_STATE)
  const [refreshNonce, setRefreshNonce] = useState(0)

  const refresh = useCallback(() => {
    setRefreshNonce((value) => value + 1)
  }, [])

  useIpcOn('agent.workspace.environment.changed', (event) => {
    if (workspaceId && event.workspaceId === workspaceId) refresh()
  })

  useEffect(() => {
    if (!workspaceId) {
      setState(EMPTY_FETCH_STATE)
      return
    }
    let cancelled = false
    Promise.all([
      ipcApi.request('agent.workspace.environment.list_provisioners', { workspaceId }),
      ipcApi.request('agent.workspace.environment.list_by_workspace', { workspaceId })
    ])
      .then(([provisioners, byWorkspace]) => {
        if (!cancelled) {
          setState({
            workspaceId,
            workspacePath: byWorkspace?.workspacePath ?? null,
            provisioners: Array.isArray(provisioners) ? provisioners : [],
            environments: Array.isArray(byWorkspace?.environments) ? byWorkspace.environments : []
          })
        }
      })
      .catch((error: unknown) => {
        logger.warn('Failed to load workspace environment options', error as Error)
        if (!cancelled) setState(EMPTY_FETCH_STATE)
      })
    return () => {
      cancelled = true
    }
  }, [workspaceId, snapshot.version, refreshNonce])

  const matched = workspaceId !== null && state.workspaceId === workspaceId ? state : EMPTY_FETCH_STATE
  return useMemo(
    () => ({
      ...matched,
      refresh
    }),
    [matched, refresh]
  )
}

function PluginLabel({ pluginId, labelKey }: { readonly pluginId: string; readonly labelKey: string }) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return <>{t(labelKey)}</>
}

export function WorkspaceEnvironmentBadge() {
  const { t } = useTranslation()
  return (
    <span className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-muted-foreground text-xs">
      <Copy className="size-3" />
      {t('agent.session.derived_workspace.badge')}
    </span>
  )
}

export interface WorkspaceEnvironmentComposerBarProps {
  readonly session: AgentSessionEntity
  readonly leadingControl?: ReactNode
  readonly pendingProvision: PendingEnvironmentProvision | null
  readonly onPendingProvisionChange: (next: PendingEnvironmentProvision | null) => void
  readonly onSelectEnvironment: (environmentId: string | null) => void | Promise<void>
  readonly environmentChanging?: boolean
  readonly operationId: string | null
  readonly progress: { readonly pluginId: string; readonly value: WorkspaceEnvironmentProgress } | null
  readonly onCancelProvision: () => void
  readonly registry?: UiPluginRegistry
  readonly data?: WorkspaceEnvironmentBarData
}

/**
 * Inline empty-session bar above the composer for choosing the workspace,
 * toggling isolated environments (e.g. Git Worktree), and switching branches.
 */
export function WorkspaceEnvironmentComposerBar({
  session,
  leadingControl,
  pendingProvision,
  onPendingProvisionChange,
  onSelectEnvironment,
  environmentChanging = false,
  operationId,
  progress,
  onCancelProvision,
  registry = uiPluginRegistry,
  data: prefetchedData
}: WorkspaceEnvironmentComposerBarProps) {
  const { t } = useTranslation()
  const checkboxId = useId()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const workspaceId = getUserWorkspaceId(session)
  const fetchedData = useWorkspaceEnvironmentBarData(prefetchedData ? null : workspaceId, registry)
  const resolvedData = prefetchedData ?? fetchedData
  const { workspacePath, provisioners, environments } = resolvedData

  const optionsEntry = useMemo(() => {
    void snapshot.version
    if (!pendingProvision) return undefined
    return registry
      .getSlotEntries(agentWorkspaceProvisionerOptionsSlot)
      .find(
        (entry) =>
          entry.pluginId === pendingProvision.pluginId &&
          entry.contribution.provisionerId === pendingProvision.provisionerId
      )
  }, [pendingProvision, registry, snapshot.version])

  const statusEntries = useMemo(() => {
    void snapshot.version
    return registry.getSlotEntries(agentWorkspaceInlineStatusSlot)
  }, [registry, snapshot.version])

  const hasModeChoices = provisioners.length > 0 || environments.length > 0
  if (!leadingControl && (!workspaceId || (!hasModeChoices && statusEntries.length === 0))) return null

  const isBusy = operationId !== null || environmentChanging
  const activeEnvironment = session.environment ?? null
  const isCurrentCopy = !pendingProvision && activeEnvironment === null
  const isIsolatedSession = !pendingProvision && activeEnvironment !== null
  const singleProvisioner = provisioners.length === 1 ? provisioners[0] : null
  const isSingleProvisionerChecked =
    singleProvisioner !== null &&
    ((pendingProvision?.pluginId === singleProvisioner.pluginId &&
      pendingProvision.provisionerId === singleProvisioner.provisionerId) ||
      isIsolatedSession)

  const triggerLabel = pendingProvision ? (
    <PluginLabel pluginId={pendingProvision.pluginId} labelKey={pendingProvision.labelKey} />
  ) : isIsolatedSession ? (
    activeEnvironment.name
  ) : (
    t('agent.session.derived_workspace.current_copy')
  )

  const OptionsComponent = optionsEntry?.contribution.component
  const resolvedParentPath = workspacePath ?? session.workspace?.path ?? ''
  const activeWorkingDirectory = session.environment?.path ?? session.workspace?.path ?? ''

  const renderEnvironmentDropdown = (compact: boolean) => (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) resolvedData.refresh()
      }}>
      <DropdownMenuTrigger asChild disabled={isBusy}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="derived-workspace-mode-trigger"
          aria-label={compact && !isIsolatedSession ? t('agent.session.derived_workspace.menu_title') : undefined}
          className={cn(
            'h-6.5 gap-1 rounded-md text-xs text-muted-foreground hover:bg-background/70 hover:text-foreground',
            compact ? (isIsolatedSession ? 'max-w-44 px-1.5' : 'px-1.5') : 'max-w-64 gap-1.5 px-2'
          )}>
          {compact ? (
            isIsolatedSession ? (
              <>
                <Copy className="size-3 shrink-0" />
                <span className="truncate">{activeEnvironment.name}</span>
                <ChevronDown className="size-3 shrink-0" />
              </>
            ) : (
              <ChevronDown className="size-3.5 shrink-0" />
            )
          ) : (
            <>
              {pendingProvision || isIsolatedSession ? (
                <Copy className="size-3.5 shrink-0" />
              ) : (
                <Folder className="size-3.5 shrink-0" />
              )}
              <span className="truncate">{triggerLabel}</span>
              <ChevronDown className="size-3 shrink-0" />
            </>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          {t('agent.session.derived_workspace.menu_title')}
        </DropdownMenuLabel>
        <DropdownMenuItem
          onSelect={() => {
            onPendingProvisionChange(null)
            if (activeEnvironment !== null) {
              void onSelectEnvironment(null)
            }
          }}>
          <Folder className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">{t('agent.session.derived_workspace.current_copy')}</span>
          {isCurrentCopy && <Check className="size-3.5 shrink-0 text-foreground" />}
        </DropdownMenuItem>
        {provisioners.map((provisioner) => {
          const selected =
            pendingProvision?.pluginId === provisioner.pluginId &&
            pendingProvision.provisionerId === provisioner.provisionerId
          return (
            <DropdownMenuItem
              key={`${provisioner.pluginId}:${provisioner.provisionerId}`}
              onSelect={() =>
                onPendingProvisionChange({
                  pluginId: provisioner.pluginId,
                  provisionerId: provisioner.provisionerId,
                  labelKey: provisioner.labelKey,
                  options: {}
                })
              }>
              <Copy className="size-3.5 shrink-0" />
              <span className="flex-1 truncate">
                <PluginLabel pluginId={provisioner.pluginId} labelKey={provisioner.labelKey} />
              </span>
              {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
            </DropdownMenuItem>
          )
        })}
        {environments.length > 0 && (
          <>
            <DropdownMenuSeparator />
            {environments.map((env) => {
              const selected = !pendingProvision && activeEnvironment?.id === env.id
              return (
                <DropdownMenuItem
                  key={env.id}
                  onSelect={() => {
                    onPendingProvisionChange(null)
                    if (activeEnvironment?.id !== env.id) {
                      void onSelectEnvironment(env.id)
                    }
                  }}>
                  <Copy className="size-3.5 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{env.name}</span>
                    <span className="truncate text-xs text-muted-foreground">{env.path}</span>
                  </div>
                  {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
                </DropdownMenuItem>
              )
            })}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        {leadingControl}
        {leadingControl && workspaceId !== null && hasModeChoices ? (
          <span aria-hidden className="h-3.5 w-px shrink-0 bg-border/70" />
        ) : null}
        {workspaceId !== null && hasModeChoices ? (
          singleProvisioner !== null ? (
            <>
              <label
                htmlFor={checkboxId}
                className={cn(
                  'inline-flex h-6.5 items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors select-none',
                  isBusy ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                  isSingleProvisionerChecked
                    ? 'bg-background/80 font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:bg-background/70 hover:text-foreground'
                )}>
                <Checkbox
                  id={checkboxId}
                  size="sm"
                  className="size-3.5 border-border-strong bg-background"
                  checked={isSingleProvisionerChecked}
                  disabled={isBusy}
                  onCheckedChange={(checked) => {
                    if (checked === true) {
                      onPendingProvisionChange({
                        pluginId: singleProvisioner.pluginId,
                        provisionerId: singleProvisioner.provisionerId,
                        labelKey: singleProvisioner.labelKey,
                        options: {}
                      })
                    } else {
                      onPendingProvisionChange(null)
                      if (activeEnvironment !== null) {
                        void onSelectEnvironment(null)
                      }
                    }
                  }}
                />
                <span className="truncate">
                  <PluginLabel pluginId={singleProvisioner.pluginId} labelKey={singleProvisioner.labelKey} />
                </span>
              </label>
              {environments.length > 0 ? renderEnvironmentDropdown(true) : null}
            </>
          ) : (
            renderEnvironmentDropdown(false)
          )
        ) : null}
      </div>

      {workspaceId !== null ? (
        <div className="flex min-w-0 items-center gap-1.5">
          {operationId !== null ? (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              {progress ? (
                <PluginLabel pluginId={progress.pluginId} labelKey={progress.value.stageKey} />
              ) : (
                t('agent.session.derived_workspace.creating')
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('agent.session.derived_workspace.cancel')}
                onClick={onCancelProvision}>
                <X className="size-3" />
              </Button>
            </span>
          ) : pendingProvision !== null ? (
            OptionsComponent && (
              <ErrorBoundary>
                <PluginScopeProvider pluginId={pendingProvision.pluginId}>
                  <OptionsComponent
                    parentPath={resolvedParentPath}
                    value={pendingProvision.options}
                    onChange={(options) => onPendingProvisionChange({ ...pendingProvision, options })}
                    disabled={isBusy}
                  />
                </PluginScopeProvider>
              </ErrorBoundary>
            )
          ) : (
            statusEntries.map((entry) => {
              const StatusComponent = entry.contribution.component
              return (
                <ErrorBoundary key={`${entry.pluginId}:${entry.contribution.id}`}>
                  <PluginScopeProvider pluginId={entry.pluginId}>
                    <StatusComponent workspacePath={activeWorkingDirectory} isIsolated={isIsolatedSession} />
                  </PluginScopeProvider>
                </ErrorBoundary>
              )
            })
          )}
        </div>
      ) : null}
    </div>
  )
}
