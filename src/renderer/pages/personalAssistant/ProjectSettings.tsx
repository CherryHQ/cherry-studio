import { type FormEvent, type ReactElement, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { PromptEditorField } from '@renderer/components/PromptEditorField'
import { useDataChange, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { ProjectScope, UpdateProject } from '@shared/data/api/schemas/personalAssistant'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { SharedAssistantSettings } from './SharedAssistantSettings'
import { useProjectScopes, workspaceLabel } from './useProjectScopes'

const stateKeys = {
  active: 'personal_assistant.project.state.active',
  paused: 'personal_assistant.project.state.paused',
  archived: 'personal_assistant.project.state.archived'
} as const satisfies Record<ProjectScope['state'], string>

export function ProjectScopePicker({
  projects,
  workspaceId,
  onChange
}: {
  projects: readonly ProjectScope[]
  workspaceId?: string
  onChange: (workspaceId?: string) => void
}) {
  const { t } = useTranslation()
  const selected = projects.find((project) => project.workspaceId === workspaceId)
  const options = projects.filter((project) => project.state !== 'archived' || project === selected)
  return (
    <Select
      value={workspaceId ? `project:${workspaceId}` : 'unscoped'}
      onValueChange={(value) => {
        if (value === 'unscoped') return onChange()
        const option = options.find((project) => `project:${project.workspaceId}` === value)
        if (option) onChange(option.workspaceId)
      }}>
      <SelectTrigger size="sm" variant="ghost" className="max-w-52" aria-label={t('personal_assistant.project.scope')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="unscoped">{t('personal_assistant.project.unscoped')}</SelectItem>
        {workspaceId && !selected ? (
          <SelectItem value={`project:${workspaceId}`} disabled>
            {t('personal_assistant.project.unavailable')}
          </SelectItem>
        ) : null}
        {options.map((project) => (
          <SelectItem key={project.workspaceId} value={`project:${project.workspaceId}`}>
            {workspaceLabel(project, projects)}
            {project.state !== 'active' ? ` · ${t(stateKeys[project.state])}` : null}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

type SettingsView =
  | { kind: 'list' }
  | { kind: 'create' }
  | { kind: 'enable' }
  | { kind: 'edit'; workspaceId: string }
  | { kind: 'shared' }

type ProjectSettingsProps = {
  workspaceId?: string
  onSaved?: (scope: ProjectScope) => void
  trigger?: ReactElement
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ProjectSettings({ workspaceId, onSaved, trigger, open, onOpenChange }: ProjectSettingsProps) {
  const { t } = useTranslation()
  const { projects, error, isLoading, refresh } = useProjectScopes(open)
  const [view, setView] = useState<SettingsView>({ kind: 'list' })
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null)
  const [name, setName] = useState('')
  const [createRejected, setCreateRejected] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const creationKeys = useRef(new Map<string, string>())
  const nameId = useId()
  const activeView: SettingsView = workspaceId && view.kind !== 'shared' ? { kind: 'edit', workspaceId } : view
  const shared = activeView.kind === 'shared'
  const editing =
    activeView.kind === 'edit' && projects.find((project) => project.workspaceId === activeView.workspaceId)

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await action()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  function saved(scope: ProjectScope) {
    onSaved?.(scope)
    void refresh()
  }

  function changeOpen(nextOpen: boolean) {
    if (busyRef.current) return
    if (!nextOpen) setView({ kind: 'list' })
    onOpenChange(nextOpen)
  }

  function create(event: FormEvent) {
    event.preventDefault()
    const normalizedName = name.trim()
    if (!normalizedName) return
    void run(async () => {
      setCreateRejected(false)
      const operationKey = creationKeys.current.get(normalizedName) ?? crypto.randomUUID()
      creationKeys.current.set(normalizedName, operationKey)
      let project: ProjectScope
      try {
        project = await ipcApi.request('ai.personal_assistant.projects.create', { name: normalizedName, operationKey })
      } catch (error) {
        const rejected =
          error instanceof IpcError &&
          (error.code === IpcErrorCode.FORBIDDEN_SENDER ||
            error.code === IpcErrorCode.ROUTE_NOT_FOUND ||
            error.code === IpcErrorCode.VALIDATION_FAILED)
        if (rejected) creationKeys.current.delete(normalizedName)
        setCreateRejected(rejected)
        return
      }
      if (!project?.workspaceId) return
      creationKeys.current.delete(normalizedName)
      setName('')
      setView({ kind: 'list' })
      saved(project)
    })
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      {trigger ? (
        <Tooltip content={t('personal_assistant.project.settings')} asChild>
          <DialogTrigger asChild>{trigger}</DialogTrigger>
        </Tooltip>
      ) : null}
      <DialogContent
        ref={setDialogContent}
        size="lg"
        className="flex max-h-[calc(100dvh-2rem)] flex-col"
        guardDismiss={busy}
        showCloseButton={!busy}
        closeLabel={t('common.close')}>
        <DialogHeader>
          <DialogTitle>
            {t(shared ? 'personal_assistant.shared_settings.title' : 'personal_assistant.project.settings')}
          </DialogTitle>
          <DialogDescription>
            {t(shared ? 'personal_assistant.shared_settings.scope' : 'personal_assistant.project.settings_help')}
          </DialogDescription>
        </DialogHeader>
        <ScrollArea
          className="-m-1 min-h-0"
          viewportProps={{ className: 'overscroll-contain' }}
          contentProps={{ className: 'flex flex-col gap-4 p-1' }}>
          {(!workspaceId && activeView.kind !== 'list') || shared ? (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              disabled={busy}
              onClick={() => setView({ kind: 'list' })}>
              {t('common.back')}
            </Button>
          ) : null}
          {error && activeView.kind !== 'create' && !shared ? (
            <Alert
              type="error"
              message={t('personal_assistant.project.load_error')}
              action={
                <Button size="sm" variant="outline" onClick={() => void refresh()}>
                  {t('common.retry')}
                </Button>
              }
            />
          ) : null}
          {isLoading && activeView.kind !== 'create' && !shared ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          ) : null}
          {activeView.kind === 'list' || activeView.kind === 'edit' ? (
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              disabled={busy}
              onClick={() => setView({ kind: 'shared' })}>
              {t('personal_assistant.shared_settings.title')}
            </Button>
          ) : null}
          {shared && <SharedAssistantSettings busy={busy} run={run} portalContainer={dialogContent} />}
          {activeView.kind === 'list' ? (
            <>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setView({ kind: 'create' })}>{t('personal_assistant.project.create')}</Button>
                <Button variant="outline" disabled={isLoading || !!error} onClick={() => setView({ kind: 'enable' })}>
                  {t('personal_assistant.project.enable_existing')}
                </Button>
              </div>
              {!isLoading && !error && projects.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('personal_assistant.project.empty')}</p>
              ) : null}
              {projects.length ? (
                <ul className="divide-y divide-border-subtle">
                  {projects.map((project) => (
                    <li key={project.workspaceId}>
                      <Button
                        variant="ghost"
                        className="h-auto w-full justify-between gap-2 py-2 text-start"
                        onClick={() => setView({ kind: 'edit', workspaceId: project.workspaceId })}>
                        <span className="min-w-0 truncate">{workspaceLabel(project, projects)}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">{t(stateKeys[project.state])}</span>
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}
          {activeView.kind === 'create' ? (
            <form onSubmit={create} className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={nameId}>{t('common.name')}</Label>
                <Input
                  id={nameId}
                  required
                  value={name}
                  disabled={busy}
                  onChange={(event) => {
                    setName(event.target.value)
                    setCreateRejected(false)
                  }}
                />
              </div>
              {createRejected ? (
                <Alert type="error" message={t('personal_assistant.project.save_error')} />
              ) : !busy && creationKeys.current.has(name.trim()) ? (
                <Alert type="warning" role="alert" message={t('personal_assistant.project.create_unknown')} />
              ) : null}
              <Button type="submit" disabled={busy || !name.trim()} className="self-end">
                {busy
                  ? t('common.loading')
                  : creationKeys.current.has(name.trim())
                    ? t('common.retry')
                    : t('personal_assistant.project.create')}
              </Button>
            </form>
          ) : null}
          {activeView.kind === 'enable' && !error ? (
            <EnableProject
              projects={projects}
              busy={busy}
              run={run}
              onSaved={(scope) => {
                setView({ kind: 'list' })
                saved(scope)
              }}
            />
          ) : null}
          {activeView.kind === 'edit' && editing ? (
            <EditProject
              key={editing.workspaceId}
              project={editing}
              busy={busy}
              loadError={!!error}
              run={run}
              refresh={refresh}
              onSaved={saved}
            />
          ) : null}
          {activeView.kind === 'edit' && !editing && !error && !isLoading ? (
            <Alert type="error" message={t('personal_assistant.project.unavailable')} />
          ) : null}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}

type ProjectActionProps = {
  busy: boolean
  run: (action: () => Promise<void>) => Promise<void>
  onSaved: (scope: ProjectScope) => void
}

function EnableProject({ projects, busy, run, onSaved }: ProjectActionProps & { projects: ProjectScope[] }) {
  const { t } = useTranslation()
  const {
    data: workspaces,
    error: loadError,
    isLoading,
    refetch
  } = useQuery('/agent-workspaces', {
    swrOptions: { revalidateOnMount: false }
  })
  // Another window can register a workspace while this picker has no subscription.
  useEffect(() => {
    void refetch()
  }, [refetch])
  useDataChange('/agent-workspaces', () => void refetch())
  const { trigger } = useMutation('POST', '/pa/projects')
  const [selectedId, setSelectedId] = useState<string>()
  const [error, setError] = useState<'select' | 'register' | 'enable'>()
  const available = (workspaces ?? []).filter(
    (workspace) => workspace.type === 'user' && !projects.some((project) => project.workspaceId === workspace.id)
  )
  const existing = projects.find((project) => project.workspaceId === selectedId)
  const workdir = available.find((workspace) => workspace.id === selectedId)

  function browse() {
    void run(async () => {
      setError(undefined)
      let path: OutputFor<'file.select_folder'>
      try {
        path = await ipcApi.request('file.select_folder', { canCreateDirectory: false })
      } catch {
        setError('select')
        return
      }
      if (!path) return
      try {
        const workspace = await ipcApi.request('ai.agent.workspace.register', { path })
        setSelectedId(workspace.id)
        void refetch()
      } catch {
        setError('register')
      }
    })
  }

  function enable() {
    if (existing) {
      onSaved(existing)
      return
    }
    if (!workdir || loadError) return
    void run(async () => {
      setError(undefined)
      let project: ProjectScope
      try {
        project = await trigger({ body: { workspaceId: workdir.id } })
      } catch {
        setError('enable')
        return
      }
      onSaved(project)
    })
  }

  const errorKeys = {
    select: 'agent.session.workspace_selector.select_failed',
    register: 'agent.session.workspace_selector.create_failed',
    enable: 'personal_assistant.project.save_error'
  } as const

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start gap-2">
        <Select
          value={selectedId ?? ''}
          disabled={busy || !!loadError || isLoading || !available.length}
          onValueChange={(id) => {
            setSelectedId(id)
            setError(undefined)
          }}>
          <SelectTrigger className="max-w-full" aria-label={t('agent.session.workspace_selector.placeholder')}>
            <SelectValue placeholder={t('agent.session.workspace_selector.placeholder')} />
          </SelectTrigger>
          <SelectContent>
            {available.map((workspace) => (
              <SelectItem value={workspace.id} key={workspace.id}>
                <span>{workspace.name}</span>
                <span className="min-w-0 truncate text-xs text-muted-foreground" title={workspace.path}>
                  {workspace.path}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="outline" disabled={busy} onClick={browse}>
          {t('personal_assistant.project.browse')}
        </Button>
      </div>
      {loadError ? (
        <Alert
          type="error"
          message={t('personal_assistant.project.workspaces_error')}
          action={
            <Button size="sm" variant="outline" onClick={() => void refetch()}>
              {t('common.retry')}
            </Button>
          }
        />
      ) : isLoading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('common.loading')}
        </p>
      ) : null}
      {error ? <Alert type="error" message={t(errorKeys[error])} /> : null}
      {existing ? (
        <Alert
          message={t('personal_assistant.project.already_enabled', { name: workspaceLabel(existing, projects) })}
        />
      ) : null}
      <Button className="self-end" disabled={busy || (!workdir && !existing)} onClick={enable}>
        {existing ? t('common.back') : t('personal_assistant.project.enable')}
      </Button>
    </div>
  )
}

type ProjectDraft = { base: ProjectScope; name: string; instructions: string }
type ProjectChanges = Pick<UpdateProject, 'name' | 'instructions'>

function initialDraft(project: ProjectScope): ProjectDraft {
  return { base: project, name: project.name, instructions: project.instructions }
}

function changesFrom({ base, name, instructions }: ProjectDraft): ProjectChanges {
  return {
    ...(name.trim() !== base.name && { name: name.trim() }),
    ...(instructions !== base.instructions && { instructions })
  }
}

function EditProject({
  project,
  busy,
  loadError,
  run,
  onSaved,
  refresh
}: ProjectActionProps & {
  project: ProjectScope
  loadError: boolean
  refresh: () => Promise<void>
}) {
  const { t } = useTranslation()
  const nameId = useId()
  const { trigger } = useMutation('PUT', '/pa/projects/:workspaceId')
  const [draft, setDraft] = useState<ProjectDraft>()
  const [lastSaved, setLastSaved] = useState<ProjectScope>()
  const [error, setError] = useState<'conflict' | 'save'>()
  const latest = lastSaved && lastSaved.revision > project.revision ? lastSaved : project
  const draftOutdated = draft && latest.revision > draft.base.revision
  const canRefreshCleanDraft = draftOutdated && error !== 'conflict' && !Object.keys(changesFrom(draft)).length
  const current = draft && !canRefreshCleanDraft ? draft : initialDraft(latest)
  const changes = changesFrom(current)
  const dirty = Object.keys(changes).length > 0
  const outdated = latest.revision > current.base.revision
  const conflict = error === 'conflict' || (dirty && outdated)
  const disabled = busy || loadError || conflict

  function edit(changes: ProjectChanges) {
    setDraft({ ...current, ...changes })
    if (error === 'save') setError(undefined)
  }

  function review(keepEdits: boolean) {
    setDraft(keepEdits ? { ...initialDraft(latest), ...changes } : undefined)
    setError(undefined)
  }

  function save(patch: Omit<UpdateProject, 'expectedRevision'>) {
    if (disabled) return
    void run(async () => {
      setError(undefined)
      let result: ProjectScope
      try {
        result = await trigger({
          params: { workspaceId: project.workspaceId },
          body: { ...patch, expectedRevision: current.base.revision }
        })
      } catch (error) {
        if (isDataApiError(error) && error.code === ErrorCode.CONFLICT) {
          setDraft(current)
          setError('conflict')
          void refresh()
        } else {
          setError('save')
        }
        return
      }
      setLastSaved(result)
      setDraft(patch.state && dirty ? { ...initialDraft(result), ...changes } : undefined)
      onSaved(result)
    })
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (dirty && current.name.trim()) save(changes)
      }}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={nameId}>{t('common.name')}</Label>
        <Input
          id={nameId}
          required
          value={current.name}
          disabled={busy}
          onChange={(event) => edit({ name: event.target.value })}
        />
      </div>
      <PromptEditorField
        label={<span className="text-sm font-medium">{t('personal_assistant.project.instructions')}</span>}
        editorLabel={t('personal_assistant.project.instructions')}
        value={current.instructions}
        onChange={(instructions) => edit({ instructions })}
        minHeight="100px"
        maxHeight="30vh"
        disabled={busy}
      />
      {latest.binding === 'needs_repair' ? (
        <Alert type="warning" message={t('personal_assistant.project.binding_unavailable')} />
      ) : null}
      {conflict ? (
        <Alert type="error">
          <p className="font-medium">{t('personal_assistant.project.conflict')}</p>
          {outdated && !loadError ? (
            <>
              <dl className="my-2 space-y-1 break-words">
                <dt className="font-medium">{t('personal_assistant.project.latest_name')}</dt>
                <dd>{latest.name}</dd>
                <dt className="font-medium">{t('personal_assistant.project.latest_instructions')}</dt>
                <dd>
                  <ScrollArea className="max-h-32" contentProps={{ className: 'whitespace-pre-wrap' }}>
                    {latest.instructions || t('personal_assistant.project.no_instructions')}
                  </ScrollArea>
                </dd>
              </dl>
              <div className="flex flex-wrap gap-2">
                {dirty ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => review(true)}>
                    {t('personal_assistant.project.keep_edits')}
                  </Button>
                ) : null}
                <Button type="button" size="sm" variant="ghost" onClick={() => review(false)}>
                  {t('personal_assistant.project.use_latest')}
                </Button>
              </div>
            </>
          ) : (
            <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>
              {t('common.retry')}
            </Button>
          )}
        </Alert>
      ) : error === 'save' ? (
        <Alert type="error" message={t('personal_assistant.project.save_error')} />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-sm text-muted-foreground">{t(stateKeys[latest.state])}</span>
        {latest.state !== 'archived' ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => save({ state: 'archived' })}>
            {t('personal_assistant.project.archive')}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => save({ state: latest.state === 'active' ? 'paused' : 'active' })}>
          {t(
            latest.state === 'active'
              ? 'personal_assistant.project.pause'
              : latest.state === 'paused'
                ? 'personal_assistant.project.resume'
                : 'personal_assistant.project.restore'
          )}
        </Button>
        <Button type="submit" size="sm" disabled={disabled || !dirty || !current.name.trim()}>
          {t('common.save')}
        </Button>
      </div>
      {latest.state === 'archived' ? (
        <p className="text-sm text-muted-foreground">{t('personal_assistant.project.archived_help')}</p>
      ) : null}
    </form>
  )
}
