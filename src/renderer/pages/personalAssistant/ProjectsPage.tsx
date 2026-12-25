import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { FolderCog } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWRMutation from 'swr/mutation'

import { Alert, Button, ScrollArea } from '@cherrystudio/ui'
import { NavbarHeader } from '@renderer/components/Navbar'
import { dataApiService } from '@renderer/data/DataApiService'
import type { PersonalAssistantBinding, ProjectScope, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import { BindingRecovery, isBindingConflict } from './BindingRecovery'
import { CoordinatorConversation } from './CoordinatorConversation'
import { type PendingPlanRuns, ProjectOverview } from './ProjectOverview'
import { readWorkContinuation, type WorkContinuationSearch } from './projectRouteSearch'
import { ProjectSettings } from './ProjectSettings'
import { useProjectScopes, workspaceLabel } from './useProjectScopes'
import { useWorkContinuation } from './useProjectWork'

const route = getRouteApi('/app/projects')
const stateKeys = {
  active: 'personal_assistant.project.state.active',
  paused: 'personal_assistant.project.state.paused',
  archived: 'personal_assistant.project.state.archived'
} as const

function ProjectConversation({
  project,
  continuation,
  onClear
}: {
  project: ProjectScope
  continuation?: WorkContinuationSearch
  onClear: () => void
}) {
  const { t } = useTranslation()
  const { workspaceId } = project
  const { selected, waiting, ready, unavailable } = useWorkContinuation(continuation, workspaceId)
  const requested = useRef(false)
  const [recoveredBinding, setRecoveredBinding] = useState<PersonalAssistantBinding>()
  const {
    data: ensuredBinding,
    error,
    trigger
  } = useSWRMutation(['pa-project-binding', workspaceId], () =>
    dataApiService.post('/pa/scopes/ensure', { body: { workspaceId } })
  )
  const binding = recoveredBinding ?? ensuredBinding
  const ensure = () => void trigger().catch(() => undefined)
  useEffect(() => {
    if (waiting || unavailable || requested.current) return
    requested.current = true
    void trigger().catch(() => undefined)
  }, [trigger, unavailable, waiting])
  if (unavailable)
    return (
      <div className="m-4">
        <Alert
          type="error"
          message={t('personal_assistant.work.unavailable')}
          action={
            <Button size="sm" variant="outline" onClick={onClear}>
              {t('personal_assistant.work.remove')}
            </Button>
          }
        />
      </div>
    )
  if (error && !recoveredBinding) {
    if (isBindingConflict(error, workspaceId))
      return (
        <div className="m-4">
          <BindingRecovery workspaceId={workspaceId} onReady={setRecoveredBinding} />
        </div>
      )
    return (
      <div className="m-4">
        <Alert
          type="error"
          message={t('personal_assistant.load_error')}
          action={
            <Button size="sm" variant="outline" onClick={ensure}>
              {t('common.retry')}
            </Button>
          }
        />
      </div>
    )
  }
  if (!binding || !ready)
    return (
      <p role="status" className="m-auto text-sm text-muted-foreground">
        {t('common.loading')}
      </p>
    )
  return (
    <CoordinatorConversation
      key={binding.mainSessionId}
      binding={binding}
      coordinatorWorkspaceId={workspaceId}
      continuation={selected}
      continuationPending={waiting}
      onClearContinuation={continuation ? onClear : undefined}
    />
  )
}

export default function ProjectsPage() {
  const { t } = useTranslation()
  const search = route.useSearch()
  const navigate = useNavigate()
  const { projects, isLoading, error, refresh } = useProjectScopes()
  const project = !error ? projects.find((item) => item.workspaceId === search.workspaceId) : undefined
  const pendingRuns = useRef<PendingPlanRuns>(new Map())
  const [archived, setArchived] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [editWorkspaceId, setEditWorkspaceId] = useState<string>()
  const canOpen = project?.state === 'active' && project.binding !== 'needs_repair'
  const continuation = search.invalidWorkReference ? undefined : readWorkContinuation({ ...search })
  const invalidWorkReference =
    search.invalidWorkReference || (!project && !!search.workRef) || (!canOpen && !!continuation)
  const inConversation = canOpen && !search.workRef && search.view !== 'overview'
  const showArchived = archived || project?.state === 'archived'
  const visible = error ? [] : projects.filter((item) => (item.state === 'archived') === showArchived)
  const name = project ? workspaceLabel(project, projects) : undefined

  useEffect(() => {
    if (project && !canOpen && !invalidWorkReference && search.view !== 'overview') {
      void navigate({
        to: '/app/projects',
        search: { workspaceId: project.workspaceId, workRef: search.workRef, view: 'overview' },
        replace: true
      })
    }
  }, [canOpen, invalidWorkReference, navigate, project, search.view, search.workRef])

  const preview = (workRef?: string) => {
    if (project)
      void navigate({ to: '/app/projects', search: { workspaceId: project.workspaceId, view: 'overview', workRef } })
  }
  const continueWork = (work: WorkCardData) => {
    const continuation = work.continuation
    if (!continuation || !project || work.workspaceId !== project.workspaceId || project.state !== 'active') return
    const target = continuation.coordinatorWorkspaceId
    const selected: WorkContinuationSearch = {
      continueWorkRef: work.workRef,
      workWorkspaceId: project.workspaceId,
      expectedRevision: work.revision
    }
    if (target === undefined) {
      void navigate({ to: '/app/personal-assistant', search: selected })
    } else if (target === project.workspaceId && canOpen) {
      void navigate({ to: '/app/projects', search: { workspaceId: target, view: 'conversation', ...selected } })
    }
  }

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground" data-ui="projects.view">
      <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[13rem_minmax(0,1fr)] md:grid-rows-1">
        <nav aria-label={t('title.projects')} className="min-h-0 border-b md:border-r md:border-b-0">
          <ScrollArea className="max-h-48 md:h-full md:max-h-none" contentProps={{ className: 'px-2 pb-2' }}>
            <NavbarHeader className="gap-2 px-1">
              <h1 className="truncate text-sm font-medium">{t('title.projects')}</h1>
              <ProjectSettings
                open={manageOpen}
                onOpenChange={setManageOpen}
                trigger={
                  <Button variant="ghost" size="icon-navbar" aria-label={t('personal_assistant.projects.manage')}>
                    <FolderCog aria-hidden />
                  </Button>
                }
              />
            </NavbarHeader>
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={showArchived}
              onClick={() => {
                setArchived(!showArchived)
                if (project && (project.state === 'archived') === showArchived)
                  void navigate({ to: '/app/projects', search: {} })
              }}>
              {t('personal_assistant.projects.archived')}
            </Button>
            <ul className="mt-1 flex flex-col gap-0.5">
              {visible.map((item) => (
                <li key={item.workspaceId}>
                  <Button
                    asChild
                    size="sm"
                    variant={item.workspaceId === project?.workspaceId ? 'secondary' : 'ghost'}
                    className="w-full justify-start">
                    <Link
                      to="/app/projects"
                      search={{
                        workspaceId: item.workspaceId,
                        view: item.state === 'active' && item.binding !== 'needs_repair' ? 'conversation' : 'overview'
                      }}
                      aria-current={item.workspaceId === project?.workspaceId ? 'page' : undefined}>
                      <span className="truncate">{workspaceLabel(item, projects)}</span>
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          </ScrollArea>
        </nav>
        <div className="flex min-h-0 min-w-0 flex-col">
          {error ? (
            <div className="m-4">
              <Alert
                type="error"
                message={t('personal_assistant.project.load_error')}
                action={
                  <Button size="sm" variant="outline" onClick={() => void refresh()}>
                    {t('common.retry')}
                  </Button>
                }
              />
            </div>
          ) : isLoading && !search.invalidWorkReference ? (
            <p role="status" className="m-auto text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          ) : invalidWorkReference ? (
            <div className="m-4">
              <Alert
                type="error"
                message={t('personal_assistant.work.unavailable')}
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void navigate({
                        to: '/app/projects',
                        search: project ? { workspaceId: project.workspaceId, view: 'overview' } : {},
                        replace: true
                      })
                    }>
                    {t('personal_assistant.work.remove')}
                  </Button>
                }
              />
            </div>
          ) : project && name ? (
            <>
              <NavbarHeader className="min-w-0 flex-none gap-1 max-md:max-h-none max-md:flex-wrap">
                <h2 className="mr-auto min-w-0 truncate text-sm font-medium">{name}</h2>
                <span className="text-xs text-muted-foreground">{t(stateKeys[project.state])}</span>
                <Button asChild size="sm" variant={inConversation ? 'ghost' : 'secondary'}>
                  <Link
                    to="/app/projects"
                    search={{ workspaceId: project.workspaceId, view: 'overview' }}
                    aria-current={!inConversation ? 'page' : undefined}>
                    {t('personal_assistant.projects.overview')}
                  </Link>
                </Button>
                {canOpen ? (
                  <Button asChild size="sm" variant={inConversation ? 'secondary' : 'ghost'}>
                    <Link
                      to="/app/projects"
                      search={{ workspaceId: project.workspaceId, view: 'conversation' }}
                      aria-current={inConversation ? 'page' : undefined}>
                      {t('personal_assistant.conversation')}
                    </Link>
                  </Button>
                ) : null}
                <ProjectSettings
                  workspaceId={project.workspaceId}
                  open={editWorkspaceId === project.workspaceId}
                  onOpenChange={(open) => setEditWorkspaceId(open ? project.workspaceId : undefined)}
                  trigger={
                    <Button size="icon-navbar" variant="ghost" aria-label={t('personal_assistant.project.settings')}>
                      <FolderCog aria-hidden />
                    </Button>
                  }
                />
              </NavbarHeader>
              {project.binding === 'needs_repair' ? (
                <div className="mx-4 mt-3">
                  <BindingRecovery workspaceId={project.workspaceId} onReady={() => void refresh()} />
                </div>
              ) : null}
              {inConversation ? (
                <ProjectConversation
                  key={project.workspaceId}
                  project={project}
                  continuation={continuation}
                  onClear={() =>
                    void navigate({
                      to: '/app/projects',
                      search: { workspaceId: project.workspaceId, view: 'conversation' },
                      replace: true
                    })
                  }
                />
              ) : (
                <ProjectOverview
                  key={project.workspaceId}
                  workspaceId={project.workspaceId}
                  workRef={search.workRef}
                  schedulingEnabled={project.schedulingEnabled === true}
                  canContinue={!!canOpen}
                  pendingRuns={pendingRuns.current}
                  onPreview={preview}
                  onContinue={continueWork}
                />
              )}
            </>
          ) : (
            <p role="status" className="m-auto p-4 text-center text-sm text-muted-foreground">
              {t(
                search.workspaceId
                  ? 'personal_assistant.project.unavailable'
                  : visible.length
                    ? 'personal_assistant.projects.choose'
                    : showArchived
                      ? 'personal_assistant.projects.no_archived'
                      : 'personal_assistant.project.empty'
              )}
            </p>
          )}
        </div>
      </div>
    </section>
  )
}
