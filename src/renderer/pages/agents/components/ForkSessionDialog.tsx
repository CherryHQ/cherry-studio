import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as z from 'zod'

import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue
} from '@cherrystudio/ui'
import { SlotOutlet } from '@renderer/components/plugins/SlotOutlet'
import { useWorkspaceEnvironmentCatalog } from '@renderer/hooks/useWorkspaceEnvironmentCatalog'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { ProvisionerInfo } from '@renderer/services/agents'
import {
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import { formatErrorMessage } from '@renderer/utils/error'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { agentSessionForkFailureReason } from '@shared/ipc/errors/ai'
import type { WorkspaceEnvironmentProgress } from '@shared/ipc/schemas/agent'

import { forkChoices, type ForkSource, runFork } from '../contributions/forkSession'
import { agentSessionForkReasonLabel } from '../messages/agentSessionFork'

interface Params {
  source: ForkSource
  messageId: string
  initialChoice: string
  onForkFailed?: () => void
}

export function optionsFor(provisioner: ProvisionerInfo) {
  return uiPluginRegistry
    .getExtensions(agentWorkspaceProvisionerOptionsSlot)
    .find(
      (item) => item.pluginId === provisioner.pluginId && item.contribution.provisionerId === provisioner.provisionerId
    )
}

function Progress({ pluginId, value }: { pluginId: string; value: WorkspaceEnvironmentProgress }) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return (
    <>
      {t(value.stageKey)}
      {value.completed != null && value.total != null && ` ${value.completed}/${value.total}`}
    </>
  )
}

export function ForkSessionForm({
  source,
  messageId,
  initialChoice,
  onForkFailed,
  open,
  resolve
}: Params & PopupInjectedProps<boolean>) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState(initialChoice)
  const [options, setOptions] = useState<unknown>({})
  const [operationId, setOperationId] = useState<string>()
  const current = useRef<string | undefined>(undefined)
  const [progress, setProgress] = useState<WorkspaceEnvironmentProgress>()
  const [error, setError] = useState<string>()
  const [cancelling, setCancelling] = useState(false)
  const data = useWorkspaceEnvironmentCatalog(source.workspace?.type === 'user' ? source.workspaceId : null)
  useUiPluginRegistrySnapshot(uiPluginRegistry)
  const choices = forkChoices(t, source, data)
  const choice = choices.find((item) => item.id === selected)
  const entry = choice?.provisioner && optionsFor(choice.provisioner)
  const busy = Boolean(operationId)
  const missingOption = entry?.contribution.schema?.fields.some((field) => {
    if (!field.required) return false
    const value = options && typeof options === 'object' ? Reflect.get(options, field.key) : undefined
    return value == null || (typeof value === 'string' && !value.trim())
  })
  useIpcOn('agent.workspace.environment.progress', (event) => {
    if (event.operationId === current.current) setProgress(event.progress)
  })
  const cancel = async () => {
    if (!current.current) {
      resolve(false)
      return
    }
    const id = current.current
    setCancelling(true)
    try {
      await ipcApi.request('ai.agent.session.fork.cancel', { operationId: id })
    } catch (cause) {
      if (current.current === id) {
        setError(formatErrorMessage(cause))
        setCancelling(false)
      }
    }
  }
  const submit = async () => {
    if (current.current || !choice || data.loading || missingOption) return
    const id = crypto.randomUUID()
    current.current = id
    setOperationId(id)
    setError(undefined)
    setProgress(undefined)
    try {
      const targetEnvironment =
        choice.target.kind === 'provision' ? { ...choice.target, options: z.json().parse(options) } : choice.target
      await runFork({ sourceSessionId: source.id, messageId, operationId: id, targetEnvironment })
      resolve(true)
    } catch (cause) {
      const reason = agentSessionForkFailureReason(cause)
      if (reason === 'cancelled') {
        resolve(false)
        return
      }
      onForkFailed?.()
      setError(reason ? agentSessionForkReasonLabel(t, reason) : formatErrorMessage(cause))
    } finally {
      current.current = undefined
      setOperationId(undefined)
      setCancelling(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !current.current) resolve(false)
      }}>
      <DialogContent className="p-0 sm:max-w-md" showCloseButton={!busy} closeOnOverlayClick={!busy}>
        <div className="grid max-h-[calc(100dvh-2rem)] min-w-0 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto overscroll-contain p-5">
          <DialogHeader>
            <DialogTitle>{t('agent_session_fork.label')}</DialogTitle>
            <DialogDescription className="break-all">{getSessionWorkingDirectory(source)}</DialogDescription>
          </DialogHeader>
          <Select
            value={selected}
            onValueChange={(value) => {
              setSelected(value)
              setOptions({})
              setError(undefined)
            }}
            disabled={busy || data.loading}>
            <SelectTrigger className="w-full" aria-label={t('agent.session.derived_workspace.menu_title')}>
              <SelectValue placeholder={t('common.loading')} />
            </SelectTrigger>
            <SelectContent>
              {choices.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {entry && (
            <SlotOutlet
              key={selected}
              entry={entry}
              intent="fork"
              sourceWorkingDirectory={getSessionWorkingDirectory(source)}
              parentPath={data.workspacePath ?? source.workspace.path}
              value={options}
              onChange={setOptions}
              disabled={busy}
            />
          )}
          {busy && (
            <div role="status" className="text-sm text-muted-foreground">
              {choice?.provisioner && progress ? (
                <Progress pluginId={choice.provisioner.pluginId} value={progress} />
              ) : (
                t('common.loading')
              )}
            </div>
          )}
          {(error || (!data.loading && !choice && !busy)) && (
            <div role="alert" className="text-sm text-destructive">
              {error ?? t('agent_session_fork.workspace_changed')}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={cancelling} onClick={() => void cancel()}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="emphasis"
              disabled={busy || data.loading || !choice || missingOption}
              loading={busy}
              onClick={() => void submit()}>
              {t('agent_session_fork.label')}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export const ForkSessionDialog = createPopup<Params, boolean>(ForkSessionForm, { dismissResult: false })
