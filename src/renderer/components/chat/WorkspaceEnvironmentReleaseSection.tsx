import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { Checkbox, Label } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'

const logger = loggerService.withContext('WorkspaceEnvironmentReleaseSection')

function inspect(environmentId: string, excludeSessionId?: string) {
  return ipcApi.request('agent.workspace.environment.inspect_release', {
    environmentId,
    ...(excludeSessionId ? { excludeSessionId } : {})
  })
}

type Inspection = Awaited<ReturnType<typeof inspect>>

/** Environment id when `environment` is an unreleased workspace environment, else `null`. */
export function getReleasableWorkspaceEnvironmentId(
  environment: Pick<AgentWorkspaceEnvironmentEntity, 'id' | 'releasedAt'> | null | undefined
): string | null {
  return environment && environment.releasedAt === null ? environment.id : null
}

/**
 * Lets the user remove or keep a session's isolated workspace environment
 * when the session is permanently deleted. Call `release` after deletion succeeds.
 */
export function useWorkspaceEnvironmentRelease(
  environmentId: string | null,
  sessionId: string | undefined,
  open: boolean
) {
  const { t } = useTranslation()
  const [inspection, setInspection] = useState<Inspection | null>(null)
  const [remove, setRemove] = useState(false)
  const [optionValues, setOptionValues] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (!open || !environmentId) return
    let cancelled = false
    inspect(environmentId, sessionId)
      .then((result) => {
        if (cancelled) return
        setInspection(result)
        setRemove(result.available && result.risks.length === 0)
        setOptionValues(Object.fromEntries(result.options.map((option) => [option.id, option.defaultChecked])))
      })
      .catch((error: unknown) => {
        logger.warn('Failed to inspect workspace environment release', error as Error)
        if (!cancelled) setInspection({ available: false, inUse: true, pluginId: '', risks: [], options: [] })
      })
    return () => {
      cancelled = true
      setInspection(null)
    }
  }, [open, sessionId, environmentId])

  const release = useCallback(async () => {
    if (!environmentId || !inspection || inspection.inUse) return
    try {
      await ipcApi.request('agent.workspace.environment.release', {
        environmentId,
        keepFiles: !remove,
        force: remove && inspection.risks.length > 0,
        options: remove ? optionValues : {}
      })
    } catch (error) {
      logger.error('Failed to release workspace environment', error as Error)
      toast.error({ title: t('conversation.delete_permanently.derived_workspace.release_failed') })
    }
  }, [environmentId, inspection, optionValues, remove, t])

  return {
    applies: environmentId !== null,
    loading: environmentId !== null && open && inspection === null,
    inspection,
    remove,
    setRemove,
    optionValues,
    setOptionValues,
    release
  }
}

export function WorkspaceEnvironmentReleaseSection({
  path,
  state,
  disabled
}: {
  readonly path: string
  readonly state: ReturnType<typeof useWorkspaceEnvironmentRelease>
  readonly disabled: boolean
}) {
  const { t } = useTranslation()
  const removeId = useId()
  const { inspection, remove, setRemove, optionValues, setOptionValues } = state
  if (!state.applies || !inspection) return null

  if (inspection.inUse) {
    return <p className="text-muted-foreground">{t('conversation.delete_permanently.derived_workspace.in_use')}</p>
  }
  if (!inspection.available) {
    return (
      <p className="break-all text-muted-foreground">
        {t('conversation.delete_permanently.derived_workspace.unavailable', { path })}
      </p>
    )
  }

  const pluginNs = [getPluginI18nNamespace(inspection.pluginId), 'translation']
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Checkbox
          id={removeId}
          checked={remove}
          disabled={disabled}
          onCheckedChange={(checked) => setRemove(checked === true)}
        />
        <Label htmlFor={removeId}>{t('conversation.delete_permanently.derived_workspace.remove')}</Label>
      </div>
      {remove && inspection.risks.length > 0 && (
        <div className="pl-6 text-destructive">
          <p>{t('conversation.delete_permanently.derived_workspace.risks')}</p>
          <ul className="list-disc pl-4">
            {inspection.risks.map((risk) => (
              <li key={risk.messageKey}>{t(risk.messageKey, { ...risk.params, ns: pluginNs })}</li>
            ))}
          </ul>
        </div>
      )}
      {remove &&
        inspection.options.map((option) => (
          <div key={option.id} className="flex items-center gap-2 pl-6">
            <Checkbox
              id={`${removeId}-${option.id}`}
              checked={optionValues[option.id] ?? false}
              disabled={disabled}
              onCheckedChange={(checked) => setOptionValues((values) => ({ ...values, [option.id]: checked === true }))}
            />
            <Label htmlFor={`${removeId}-${option.id}`}>{t(option.labelKey, { ns: pluginNs })}</Label>
          </div>
        ))}
      {!remove && (
        <p className="break-all pl-6 text-muted-foreground">
          {t('conversation.delete_permanently.derived_workspace.kept', { path })}
        </p>
      )}
    </div>
  )
}
