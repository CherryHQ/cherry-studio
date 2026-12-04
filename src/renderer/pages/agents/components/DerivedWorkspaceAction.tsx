import { Check, ChevronDown, Copy, Folder, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  getPluginI18nNamespace,
  PluginScopeProvider,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceInlineStatusSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ipcApi } from '@renderer/ipc'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { DerivedWorkspaceProgress } from '@shared/ipc/schemas/agent'

const logger = loggerService.withContext('DerivedWorkspaceAction')

export const DERIVED_WORKSPACE_CANCELLED_CODE = 'DERIVED_WORKSPACE_CANCELLED'

export interface ProvisionerInfo {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
}

export interface PendingDerivedProvision {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
  readonly options: unknown
}

export interface DerivedWorkspaceBarData {
  readonly parentPath: string | null
  readonly provisioners: readonly ProvisionerInfo[]
  readonly existingWorkspaces: readonly AgentWorkspaceEntity[]
}

const EMPTY_BAR_DATA: DerivedWorkspaceBarData = {
  parentPath: null,
  provisioners: [],
  existingWorkspaces: []
}

export function getParentWorkspaceId(session: {
  readonly workspaceId: string
  readonly workspace?: AgentSessionEntity['workspace'] | null
}): string | null {
  if (session.workspace?.type === 'user') return session.workspaceId
  if (session.workspace?.type === 'derived') return session.workspace.derived?.parentId ?? null
  return null
}

export function useDerivedWorkspaceBarData(
  parentWorkspaceId: string | null,
  registry: UiPluginRegistry = uiPluginRegistry
): DerivedWorkspaceBarData {
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const [data, setData] = useState<DerivedWorkspaceBarData>(EMPTY_BAR_DATA)

  useEffect(() => {
    if (!parentWorkspaceId) {
      setData(EMPTY_BAR_DATA)
      return
    }
    let cancelled = false
    Promise.all([
      ipcApi.request('agent.workspace.derived.list_provisioners', { parentWorkspaceId }),
      ipcApi.request('agent.workspace.derived.list_by_parent', { parentWorkspaceId })
    ])
      .then(([provisioners, byParent]) => {
        if (!cancelled) {
          setData({
            parentPath: byParent.parentPath,
            provisioners,
            existingWorkspaces: byParent.workspaces
          })
        }
      })
      .catch((error: unknown) => {
        logger.warn('Failed to load derived workspace options', error as Error)
        if (!cancelled) setData(EMPTY_BAR_DATA)
      })
    return () => {
      cancelled = true
    }
  }, [parentWorkspaceId, snapshot.version])

  return data
}

export function DerivedWorkspaceBadge() {
  const { t } = useTranslation()
  return (
    <span className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-muted-foreground text-xs">
      <Copy className="size-3" />
      {t('agent.session.derived_workspace.badge')}
    </span>
  )
}

export interface DerivedWorkspaceComposerBarProps {
  readonly session: AgentSessionEntity
  readonly pendingProvision: PendingDerivedProvision | null
  readonly onPendingProvisionChange: (next: PendingDerivedProvision | null) => void
  readonly onSelectWorkspace: (workspaceId: string) => void | Promise<void>
  readonly workspaceChanging?: boolean
  readonly operationId: string | null
  readonly progress: { readonly pluginId: string; readonly value: DerivedWorkspaceProgress } | null
  readonly onCancelProvision: () => void
  readonly registry?: UiPluginRegistry
  readonly data?: DerivedWorkspaceBarData
}

/**
 * Inline empty-session bar below the composer for switching between the
 * current working copy, applicable plugin provisioners (deferred until send),
 * and existing unreleased derived workspaces.
 */
export function DerivedWorkspaceComposerBar({
  session,
  pendingProvision,
  onPendingProvisionChange,
  onSelectWorkspace,
  workspaceChanging = false,
  operationId,
  progress,
  onCancelProvision,
  registry = uiPluginRegistry,
  data: prefetchedData
}: DerivedWorkspaceComposerBarProps) {
  const { t } = useTranslation()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const parentWorkspaceId = getParentWorkspaceId(session)
  const fetchedData = useDerivedWorkspaceBarData(prefetchedData ? null : parentWorkspaceId, registry)
  const { parentPath, provisioners, existingWorkspaces } = prefetchedData ?? fetchedData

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

  const hasModeChoices = provisioners.length > 0 || existingWorkspaces.length > 0
  if (!parentWorkspaceId || (!hasModeChoices && statusEntries.length === 0)) return null

  const isBusy = operationId !== null || workspaceChanging
  const workspace = session.workspace
  const isCurrentCopy = !pendingProvision && workspace?.type === 'user'
  const isDerivedSession = !pendingProvision && workspace?.type === 'derived'

  const triggerLabel = pendingProvision
    ? t(pendingProvision.labelKey, { ns: [getPluginI18nNamespace(pendingProvision.pluginId), 'translation'] })
    : isDerivedSession
      ? (workspace?.name ?? '')
      : t('agent.session.derived_workspace.current_copy')

  const OptionsComponent = optionsEntry?.contribution.component
  const resolvedParentPath = parentPath ?? workspace?.path ?? ''
  const inlineWorkspaceType = workspace?.type === 'derived' ? 'derived' : 'user'

  return (
    <div className="flex min-w-0 items-center justify-between gap-2 py-0.5">
      {hasModeChoices ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={isBusy}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="derived-workspace-mode-trigger"
              className="h-7 max-w-64 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground">
              {pendingProvision || isDerivedSession ? (
                <Copy className="size-3.5 shrink-0" />
              ) : (
                <Folder className="size-3.5 shrink-0" />
              )}
              <span className="truncate">{triggerLabel}</span>
              <ChevronDown className="size-3 shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-72">
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              {t('agent.session.derived_workspace.menu_title')}
            </DropdownMenuLabel>
            <DropdownMenuItem
              onSelect={() => {
                onPendingProvisionChange(null)
                if (workspace?.type === 'derived') {
                  void onSelectWorkspace(parentWorkspaceId)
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
                    {t(provisioner.labelKey, { ns: [getPluginI18nNamespace(provisioner.pluginId), 'translation'] })}
                  </span>
                  {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
                </DropdownMenuItem>
              )
            })}
            {existingWorkspaces.length > 0 && (
              <>
                <DropdownMenuSeparator />
                {existingWorkspaces.map((ws) => {
                  const selected = !pendingProvision && session.workspaceId === ws.id
                  return (
                    <DropdownMenuItem
                      key={ws.id}
                      onSelect={() => {
                        onPendingProvisionChange(null)
                        if (session.workspaceId !== ws.id) {
                          void onSelectWorkspace(ws.id)
                        }
                      }}>
                      <Copy className="size-3.5 shrink-0" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-medium">{ws.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{ws.path}</span>
                      </div>
                      {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
                    </DropdownMenuItem>
                  )
                })}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span />
      )}

      <div className="flex min-w-0 items-center gap-1.5">
        {operationId !== null ? (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            {progress
              ? t(progress.value.stageKey, { ns: [getPluginI18nNamespace(progress.pluginId), 'translation'] })
              : t('agent.session.derived_workspace.creating')}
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
                  <StatusComponent workspacePath={workspace?.path ?? ''} workspaceType={inlineWorkspaceType} />
                </PluginScopeProvider>
              </ErrorBoundary>
            )
          })
        )}
      </div>
    </div>
  )
}
