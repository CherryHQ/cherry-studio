import { Copy, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  getPluginI18nNamespace,
  PluginScopeProvider,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { DerivedWorkspaceProgress } from '@shared/ipc/schemas/agent'

const logger = loggerService.withContext('DerivedWorkspaceAction')

const CANCELLED_CODE = 'DERIVED_WORKSPACE_CANCELLED'

interface ProvisionerInfo {
  readonly pluginId: string
  readonly provisionerId: string
  readonly labelKey: string
}

/**
 * Offers plugin provisioners (for example an isolated Git worktree) for an
 * empty Session in a user workspace and replaces it with a Session in the
 * derived workspace.
 */
export function DerivedWorkspaceAction({
  session,
  onCreated,
  registry = uiPluginRegistry
}: {
  readonly session: AgentSessionEntity
  readonly onCreated: (session: AgentSessionEntity) => void
  readonly registry?: UiPluginRegistry
}) {
  const { t } = useTranslation()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const [provisioners, setProvisioners] = useState<readonly ProvisionerInfo[]>([])
  const [selecting, setSelecting] = useState<ProvisionerInfo | null>(null)
  const [operationId, setOperationId] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ pluginId: string; value: DerivedWorkspaceProgress } | null>(null)

  const parentWorkspaceId = session.workspace.type === 'user' ? session.workspaceId : null
  useEffect(() => {
    if (!parentWorkspaceId) return
    let cancelled = false
    ipcApi
      .request('agent.workspace.derived.list_provisioners', { parentWorkspaceId })
      .then((result) => {
        if (!cancelled) setProvisioners(result)
      })
      .catch((error: unknown) => logger.warn('Failed to list workspace provisioners', error as Error))
    return () => {
      cancelled = true
      setProvisioners([])
    }
  }, [parentWorkspaceId, snapshot.version])

  const optionsEntry = useMemo(() => {
    void snapshot.version
    if (!selecting) return undefined
    return registry
      .getSlotEntries(agentWorkspaceProvisionerOptionsSlot)
      .find(
        (entry) => entry.pluginId === selecting.pluginId && entry.contribution.provisionerId === selecting.provisionerId
      )
  }, [registry, selecting, snapshot.version])

  useIpcOn('agent.workspace.derived.progress', (event) => {
    if (event.operationId === operationId && selecting) {
      setProgress({ pluginId: selecting.pluginId, value: event.progress })
    }
  })

  const create = useCallback(
    async (provisioner: ProvisionerInfo, options: unknown) => {
      if (!parentWorkspaceId || !session.agentId) return
      const id = crypto.randomUUID()
      setOperationId(id)
      try {
        const created = await ipcApi.request('agent.workspace.derived.create_session', {
          operationId: id,
          agentId: session.agentId,
          name: session.name,
          model: session.model ?? null,
          parentWorkspaceId,
          pluginId: provisioner.pluginId,
          provisionerId: provisioner.provisionerId,
          options: options as never
        })
        onCreated(created)
      } catch (error) {
        if ((error as { code?: string }).code !== CANCELLED_CODE) {
          logger.error('Failed to create derived workspace session', error as Error)
          toast.error({ title: t('agent.session.derived_workspace.create_failed') })
        }
      } finally {
        setOperationId(null)
        setProgress(null)
        setSelecting(null)
      }
    },
    [onCreated, parentWorkspaceId, session.agentId, session.model, session.name, t]
  )

  const start = (provisioner: ProvisionerInfo) => {
    setSelecting(provisioner)
    const hasOptions = registry
      .getSlotEntries(agentWorkspaceProvisionerOptionsSlot)
      .some(
        (entry) =>
          entry.pluginId === provisioner.pluginId && entry.contribution.provisionerId === provisioner.provisionerId
      )
    if (!hasOptions) void create(provisioner, {})
  }

  if (session.workspace.type === 'derived') {
    return (
      <span className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-muted-foreground text-xs">
        <Copy className="size-3" />
        {t('agent.session.derived_workspace.badge')}
      </span>
    )
  }
  if (!parentWorkspaceId || provisioners.length === 0) return null

  if (operationId) {
    const stage = progress
      ? t(progress.value.stageKey, { ns: [getPluginI18nNamespace(progress.pluginId), 'translation'] })
      : t('agent.session.derived_workspace.creating')
    return (
      <span className="flex items-center gap-1 text-muted-foreground text-xs">
        {stage}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('agent.session.derived_workspace.cancel')}
          onClick={() => void ipcApi.request('agent.workspace.derived.cancel', { operationId })}>
          <X className="size-3" />
        </Button>
      </span>
    )
  }

  const OptionsComponent = optionsEntry?.contribution.component
  return (
    <>
      {provisioners.map((provisioner) => (
        <Button
          key={`${provisioner.pluginId}:${provisioner.provisionerId}`}
          variant="ghost"
          size="sm"
          onClick={() => start(provisioner)}>
          <Copy className="size-3.5" />
          {t(provisioner.labelKey, { ns: [getPluginI18nNamespace(provisioner.pluginId), 'translation'] })}
        </Button>
      ))}
      {selecting && OptionsComponent && (
        <Dialog open onOpenChange={(open) => !open && setSelecting(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {t(selecting.labelKey, { ns: [getPluginI18nNamespace(selecting.pluginId), 'translation'] })}
              </DialogTitle>
            </DialogHeader>
            <ErrorBoundary>
              <PluginScopeProvider pluginId={selecting.pluginId}>
                <OptionsComponent
                  parentPath={session.workspace.path}
                  onSubmit={(options) => void create(selecting, options)}
                  onCancel={() => setSelecting(null)}
                />
              </PluginScopeProvider>
            </ErrorBoundary>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
