import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, Label } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'

const logger = loggerService.withContext('WorkspaceEnvironmentReleaseSection')

function readReleaseState(environmentId: string, excludeSessionId?: string) {
  return ipcApi.request('agent.workspace.environment.get_release_state', {
    environmentId,
    ...(excludeSessionId ? { excludeSessionId } : {})
  })
}

type ReleaseState = Awaited<ReturnType<typeof readReleaseState>>

/** Environment id when `environment` is an unreleased workspace environment, else `null`. */
export function getReleasableWorkspaceEnvironmentId(
  environment: Pick<AgentWorkspaceEnvironmentEntity, 'id' | 'releasedAt'> | null | undefined
): string | null {
  return environment && environment.releasedAt === null ? environment.id : null
}

/**
 * Lets the user remove (asynchronously in the background) or keep a session's
 * isolated workspace environment when the session is permanently deleted.
 * Never blocks confirmation on VCS inspection; cleanup failures notify with "Delete anyway".
 */
export function useWorkspaceEnvironmentRelease(
  environmentId: string | null,
  sessionId: string | undefined,
  open: boolean
) {
  const { t } = useTranslation()
  const [releaseState, setReleaseState] = useState<ReleaseState | null>(null)
  const [remove, setRemove] = useState(true)

  useEffect(() => {
    if (!open || !environmentId) return
    let cancelled = false
    setRemove(true)
    readReleaseState(environmentId, sessionId)
      .then((result) => {
        if (cancelled) return
        setReleaseState(result)
        if (!result.available) setRemove(false)
      })
      .catch((error: unknown) => {
        logger.warn('Failed to read workspace environment release state', error as Error)
      })
    return () => {
      cancelled = true
      setReleaseState(null)
    }
  }, [open, sessionId, environmentId])

  const release = useCallback(async () => {
    if (!environmentId) return
    if (releaseState?.inUse) return

    const keepFiles = (releaseState !== null && !releaseState.available) || !remove
    if (keepFiles) {
      try {
        await ipcApi.request('agent.workspace.environment.release', {
          environmentId,
          keepFiles: true,
          force: false,
          options: {}
        })
      } catch (error) {
        if ((error as { code?: string }).code === 'WORKSPACE_ENVIRONMENT_IN_USE') return
        logger.error('Failed to mark workspace environment as kept', error as Error)
        toast.error({ title: t('conversation.delete_permanently.derived_workspace.release_failed') })
      }
      return
    }

    try {
      await ipcApi.request('agent.workspace.environment.release_async', { environmentId })
    } catch (error) {
      logger.error('Failed to schedule workspace environment cleanup', error as Error)
      toast.error({ title: t('conversation.delete_permanently.derived_workspace.release_failed') })
    }
  }, [environmentId, releaseState, remove, t])

  return {
    applies: environmentId !== null,
    releaseState,
    remove,
    setRemove,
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
  const { releaseState, remove, setRemove } = state
  if (!state.applies) return null

  if (releaseState?.inUse) {
    return <p className="text-muted-foreground">{t('conversation.delete_permanently.derived_workspace.in_use')}</p>
  }
  if (releaseState && !releaseState.available) {
    return (
      <p className="break-all text-muted-foreground">
        {t('conversation.delete_permanently.derived_workspace.unavailable', { path })}
      </p>
    )
  }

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
      {!remove && (
        <p className="pl-6 break-all text-muted-foreground">
          {t('conversation.delete_permanently.derived_workspace.kept', { path })}
        </p>
      )}
    </div>
  )
}
