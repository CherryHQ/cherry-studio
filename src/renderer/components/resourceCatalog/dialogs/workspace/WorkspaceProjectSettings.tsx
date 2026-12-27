import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Label, Textarea } from '@cherrystudio/ui'
import { BindingRecovery } from '@renderer/components/personalAssistant/BindingRecovery'
import { useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { toast } from '@renderer/services/toast'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { ProjectScope, UpdateProject } from '@shared/data/api/schemas/personalAssistant'

type ProjectDraft = {
  base?: ProjectScope
  instructions: string
  state?: ProjectScope['state']
}

export function useWorkspaceProject(workspaceId: string | undefined) {
  const { t } = useTranslation()
  const { data, error, isRefreshing, refetch } = useQuery('/pa/scopes', {
    enabled: !!workspaceId,
    swrOptions: { dedupingInterval: 0, keepPreviousData: false }
  })
  const { trigger: update } = useMutation('PUT', '/pa/projects/:workspaceId', {
    refresh: ['/pa/scopes', '/agent-workspaces', '/agent-sessions']
  })
  const [draft, setDraft] = useState<ProjectDraft>()
  const [conflict, setConflict] = useState(false)
  useEffect(() => {
    setDraft(undefined)
    setConflict(false)
  }, [workspaceId])

  const latest = data?.find((scope) => scope.workspaceId === workspaceId)
  // Keep the revision the user edited, even when another window refreshes the shared cache.
  const { base, instructions, state } = draft ?? {
    base: latest,
    instructions: latest?.instructions ?? '',
    state: latest?.state
  }
  const instructionsChanged = base ? instructions !== base.instructions : !!instructions.trim()
  const stateChanged = state !== base?.state
  const dirty = instructionsChanged || stateChanged
  const stale = conflict || (dirty && base?.revision !== latest?.revision)
  const edit = (patch: Partial<Pick<ProjectDraft, 'instructions' | 'state'>>) =>
    setDraft({ base, instructions, state, ...patch })

  const save = async (name?: string) => {
    if (!workspaceId || !dirty || stale) return false
    const body: UpdateProject = { expectedRevision: base?.revision ?? 0 }
    if (instructionsChanged) body.instructions = instructions
    if (stateChanged) body.state = state
    if (name) body.name = name

    try {
      const saved = await update({ params: { workspaceId }, body })
      setDraft({ base: saved, instructions: saved.instructions, state: saved.state })
      return true
    } catch (err) {
      if (isDataApiError(err) && err.code === ErrorCode.CONFLICT) {
        setConflict(true)
        await refetch()
      } else {
        toast.error(t('personal_assistant.project.save_error'))
      }
      return false
    }
  }

  const resolve = (keepEdits: boolean) => {
    if (!latest) return
    setDraft({
      base: latest,
      instructions: keepEdits && instructionsChanged ? instructions : latest.instructions,
      state: keepEdits && stateChanged ? state : latest.state
    })
    setConflict(false)
  }

  return {
    latest,
    instructions,
    state,
    dirty,
    stale,
    edit,
    save,
    resolve,
    error,
    loading: !data || (isRefreshing && !draft),
    refetch
  }
}

interface WorkspaceProjectSettingsProps {
  workspaceId?: string
  project: ReturnType<typeof useWorkspaceProject>
  disabled: boolean
  onResolve: (keepEdits: boolean) => void
}

export function WorkspaceProjectSettings({ workspaceId, project, disabled, onResolve }: WorkspaceProjectSettingsProps) {
  const { t } = useTranslation()
  const inputId = useId()
  const stateLabels = {
    active: t('personal_assistant.project.state.active'),
    paused: t('personal_assistant.project.state.paused'),
    archived: t('personal_assistant.project.state.archived')
  }
  const { latest, instructions, state, stale, edit, error, loading, refetch } = project

  return (
    <section className="space-y-2 border-border-subtle border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-sm">{t('title.personal_assistant')}</span>
        {state && !loading && !error ? (
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-muted-foreground text-xs">{stateLabels[state]}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || stale}
              onClick={() => edit({ state: state === 'active' ? 'paused' : 'active' })}>
              {state === 'archived'
                ? t('personal_assistant.project.restore')
                : state === 'paused'
                  ? t('personal_assistant.project.resume')
                  : t('personal_assistant.project.pause')}
            </Button>
            {state !== 'archived' ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || stale}
                onClick={() => edit({ state: 'archived' })}>
                {t('personal_assistant.project.archive')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {error ? (
        <div role="alert" className="flex items-center justify-between text-error text-xs">
          {t('personal_assistant.project.load_error')}
          <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : loading ? (
        <p className="text-muted-foreground text-xs">{t('common.loading')}</p>
      ) : (
        <>
          <Label htmlFor={inputId}>{t('personal_assistant.project.instructions')}</Label>
          <Textarea.Input
            id={inputId}
            rows={3}
            className="max-h-40 min-h-20"
            disabled={disabled}
            value={instructions}
            onValueChange={(value) => edit({ instructions: value })}
          />
          {latest?.binding === 'needs_repair' ? (
            workspaceId ? (
              <BindingRecovery workspaceId={workspaceId} onReady={() => void refetch()} />
            ) : (
              <p className="text-warning text-xs">{t('personal_assistant.project.binding_unavailable')}</p>
            )
          ) : null}
          {state === 'archived' ? (
            <p className="text-muted-foreground text-xs">{t('personal_assistant.project.archived_help')}</p>
          ) : null}
          {stale ? (
            <div role="alert" className="space-y-1 rounded-lg bg-background-subtle p-2 text-xs">
              <p>{t('personal_assistant.project.conflict')}</p>
              {latest && !disabled ? (
                <>
                  <p className="wrap-anywhere">
                    {t('personal_assistant.project.latest_name')} · {latest.name} ({stateLabels[latest.state]})
                  </p>
                  <p className="whitespace-pre-wrap wrap-anywhere">
                    {t('personal_assistant.project.latest_instructions')} ·{' '}
                    {latest.instructions || t('personal_assistant.project.no_instructions')}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    <Button type="button" variant="outline" size="sm" onClick={() => onResolve(false)}>
                      {t('personal_assistant.project.use_latest')}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => onResolve(true)}>
                      {t('personal_assistant.project.keep_edits')}
                    </Button>
                  </div>
                </>
              ) : (
                <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => void refetch()}>
                  {t('common.retry')}
                </Button>
              )}
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}
