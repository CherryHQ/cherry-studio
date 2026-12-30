import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button } from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { ResponseForPath } from '@shared/data/api/paths'
import type { PersonalAssistantBinding } from '@shared/data/api/schemas/personalAssistant'

export function isBindingConflict(error: unknown, workspaceId?: string): boolean {
  return (
    isDataApiError(error) &&
    error.code === ErrorCode.CONFLICT &&
    !!error.details &&
    'resource' in error.details &&
    error.details.resource === (workspaceId === undefined ? 'Personal Assistant' : 'Project')
  )
}

type BindingStatus = ResponseForPath<'/pa/scopes/binding-status', 'GET'>

type Props = {
  workspaceId?: string
  expectedBinding?: PersonalAssistantBinding
  onReady: (binding: PersonalAssistantBinding) => void
}

export function BindingRecovery({ workspaceId, expectedBinding, onReady }: Props) {
  const { t } = useTranslation()
  const [restoreFailed, setRestoreFailed] = useState(false)
  const [isRestoring, setRestoring] = useState(false)
  const restoringRef = useRef(false)
  const matches = (binding: PersonalAssistantBinding) =>
    !expectedBinding ||
    (binding.agentId === expectedBinding.agentId && binding.mainSessionId === expectedBinding.mainSessionId)
  const { data, error, isRefreshing, refetch } = useQuery('/pa/scopes/binding-status', {
    query: { workspaceId },
    swrOptions: {
      revalidateOnMount: true,
      keepPreviousData: false,
      dedupingInterval: 0,
      onSuccess: (status: BindingStatus) => {
        if (status.status === 'bound' && matches(status.binding)) onReady(status.binding)
      }
    }
  })
  useDataChange('/pa/scopes', (effects) => {
    if (effects.some(({ entityIds }) => !entityIds || (workspaceId !== undefined && entityIds.includes(workspaceId))))
      void refetch()
  })
  const canRestore = !restoreFailed && !error && !isRefreshing && data?.status === 'needs_repair' && data.canRestore
  const restore = async () => {
    if (!canRestore || restoringRef.current) return
    restoringRef.current = true
    setRestoring(true)
    setRestoreFailed(false)
    try {
      const binding = await ipcApi.request(
        'ai.personal_assistant.restore_session',
        workspaceId === undefined ? {} : { workspaceId }
      )
      if (matches(binding)) onReady(binding)
      else setRestoreFailed(true)
    } catch {
      setRestoreFailed(true)
    } finally {
      restoringRef.current = false
      setRestoring(false)
    }
  }
  const recheck = () => {
    setRestoreFailed(false)
    void refetch()
  }
  const needsBackup =
    !error &&
    !isRefreshing &&
    !!data &&
    (data.status === 'unbound' ||
      (data.status === 'needs_repair' && !data.canRestore) ||
      (data.status === 'bound' && !matches(data.binding)))
  const heading = t(
    workspaceId === undefined
      ? 'personal_assistant.binding_recovery.unavailable'
      : 'personal_assistant.project.binding_unavailable'
  )

  return (
    <Alert type="warning" role="alert">
      <div className="min-w-0 space-y-2">
        <p className="font-medium">{heading}</p>
        {isRefreshing ? (
          <p role="status">{t('common.loading')}</p>
        ) : error ? (
          <p>{t('personal_assistant.binding_recovery.check_failed')}</p>
        ) : restoreFailed ? (
          <p>{t('personal_assistant.binding_recovery.restore_failed')}</p>
        ) : canRestore ? (
          <p>{t('personal_assistant.binding_recovery.restore_help')}</p>
        ) : needsBackup ? (
          <>
            <p>{t('personal_assistant.binding_recovery.backup_help')}</p>
            <p>{t('restore.content')}</p>
          </>
        ) : (
          <p>{t('personal_assistant.binding_recovery.check_help')}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={isRefreshing || isRestoring} onClick={recheck}>
            {t('personal_assistant.binding_recovery.recheck')}
          </Button>
          {canRestore && (
            <Button type="button" size="sm" loading={isRestoring} disabled={isRestoring} onClick={() => void restore()}>
              {t('personal_assistant.binding_recovery.restore')}
            </Button>
          )}
          {needsBackup && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => openRoute('/settings/data', { panel: 'data' })}>
              {t('personal_assistant.binding_recovery.open_backup')}
            </Button>
          )}
        </div>
      </div>
    </Alert>
  )
}
