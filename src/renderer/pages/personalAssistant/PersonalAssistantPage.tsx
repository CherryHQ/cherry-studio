import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { BotMessageSquare, FileSymlink, FolderCog, Link2, ListChecks, X } from 'lucide-react'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import { StaticMarkdown } from '@renderer/components/markdown'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgent, useUpdateAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useModelById } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { AssistantConversation, AssistantEntry, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import { LinkedConversations } from './LinkedConversations'
import { PersonalAssistantApprovals } from './PersonalAssistantApprovals'
import PersonalAssistantComposer, { type PersonalAssistantComposerProps } from './PersonalAssistantComposer'
import { PlansButton } from './PlanCard'
import { ProjectScopePicker, ProjectSettings } from './ProjectSettings'
import { useProjectScopes, workspaceLabel } from './useProjectScopes'
import { AttachmentButtons, WorkCard, WorkDetails, workStatusKeys } from './WorkCard'

const route = getRouteApi('/app/personal-assistant')

const PublicMessage = memo(function PublicMessage({ entry }: { entry: AssistantEntry }) {
  const { t } = useTranslation()
  const input = entry.kind === 'input'
  return (
    <div className={cn('flex flex-col gap-2', input ? 'items-end' : 'items-start')}>
      {entry.text ? (
        input ? (
          <p
            dir="auto"
            className="max-w-[88%] rounded-2xl bg-muted px-4 py-2.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {entry.text}
          </p>
        ) : (
          <div className="w-full min-w-0 [overflow-wrap:anywhere]">
            <StaticMarkdown id={entry.id}>{entry.text}</StaticMarkdown>
          </div>
        )
      ) : null}
      {entry.attachments.length ? <AttachmentButtons source={entry} /> : null}
      {entry.workspaceFiles?.map((filename, index) => (
        <span key={index} className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <FileSymlink aria-hidden className="size-4" />
          {filename}
        </span>
      ))}
      {entry.state ? (
        <span className="text-xs text-muted-foreground" role="status">
          {t(entry.state === 'retry' ? 'personal_assistant.retry_hint' : 'personal_assistant.working')}
        </span>
      ) : null}
    </div>
  )
})

function Timeline({
  conversation,
  workspaceLabels,
  onContinue,
  onPreview
}: {
  conversation: AssistantConversation
  workspaceLabels: ReadonlyMap<string, string>
  onContinue: (work: WorkCardData) => void
  onPreview: (workRef: string) => void
}) {
  const { t } = useTranslation()
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const items = useMemo(
    () => [...conversation.entries, ...conversation.work].sort((a, b) => a.createdAt - b.createdAt),
    [conversation]
  )
  useLayoutEffect(() => {
    const view = viewport.current
    if (!view?.firstElementChild) return
    const scroll = () => {
      if (follow.current) view.scrollTop = view.scrollHeight
    }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(view.firstElementChild)
    return () => observer.disconnect()
  }, [items])
  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto px-4"
      ref={viewport}
      onScroll={({ currentTarget: v }) => {
        follow.current = v.scrollHeight - v.scrollTop - v.clientHeight < 72
      }}>
      <div
        role="log"
        aria-label={t('personal_assistant.conversation')}
        className="mx-auto flex max-w-3xl flex-col gap-5 px-1 py-6">
        {items.map((item) =>
          'kind' in item ? (
            <PublicMessage key={item.id} entry={item} />
          ) : (
            <WorkCard
              key={item.workRef}
              work={item}
              workspaceLabel={item.workspaceId ? workspaceLabels.get(item.workspaceId) : undefined}
              onContinue={onContinue}
              onPreview={onPreview}
            />
          )
        )}
      </div>
    </div>
  )
}

function AssistantConversationView({ agentId }: { agentId: string }) {
  const { t } = useTranslation()
  const { workRef } = route.useSearch()
  const navigate = useNavigate()
  const { agent, error: agentError, revalidate: refetchAgent } = useAgent(agentId)
  const { model } = useModelById(agent?.model)
  const { providers } = useProviders()
  const filter = useAgentModelFilter('pi-durable')
  const { updateModel } = useUpdateAgent()
  const { data, error, refetch } = useQuery('/pa/conversation', {
    swrOptions: { revalidateOnMount: true, keepPreviousData: false }
  })
  useDataChange('/pa/conversation', () => void refetch())
  const { projects, error: scopeError, refresh: refreshProjects } = useProjectScopes()
  const hasWorkspaces = !!data?.work.some((work) => work.workspaceId)
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces', { enabled: hasWorkspaces })
  useDataChange(hasWorkspaces ? '/agent-workspaces' : [], () => void refetchWorkspaces())
  const workspaceLabels = useMemo(() => {
    const names = new Map(workspaces?.map(({ id, name }) => [id, { workspaceId: id, name }]))
    for (const project of projects) names.set(project.workspaceId, project)
    const named = [...names.values()]
    const labels = new Map<string, string>()
    for (const { workspaceId } of data?.work ?? []) {
      if (!workspaceId || labels.has(workspaceId)) continue
      const workspace = names.get(workspaceId)
      labels.set(workspaceId, workspace ? workspaceLabel(workspace, named) : `#${workspaceId.slice(-8)}`)
    }
    return labels
  }, [data?.work, projects, workspaces])
  const [workspaceId, setWorkspaceId] = useState<string>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [linking, setLinking] = useState(false)
  const [selected, setSelected] = useState<WorkCardData>()
  const [workOpen, setWorkOpen] = useState(false)
  const [submissionError, setSubmissionError] = useState<{
    text: string
    workspaceId?: string
    blockedRevision?: number
    workRef?: string
  }>()
  const currentWork = selected && data?.work.find((work) => work.workRef === selected.workRef)
  const stale =
    selected && (currentWork?.revision !== selected.revision || currentWork?.workspaceId !== selected.workspaceId)
  const detailWork = workRef ? data?.work.find((work) => work.workRef === workRef) : undefined
  const effectiveWorkspaceId = workspaceId ?? selected?.workspaceId
  const project = projects.find((item) => item.workspaceId === effectiveWorkspaceId)
  const message =
    submissionError?.workspaceId === effectiveWorkspaceId &&
    (submissionError?.blockedRevision === undefined || submissionError.blockedRevision === project?.revision) &&
    submissionError?.workRef === selected?.workRef
      ? submissionError?.text
      : undefined
  const mismatched = workspaceId !== undefined && selected && selected.workspaceId !== workspaceId
  const unavailable = (workspaceId !== undefined && (scopeError || !project)) || (project && project.state !== 'active')
  const blocked = stale
    ? t('personal_assistant.work.changed')
    : mismatched
      ? t('personal_assistant.project.work_scope_mismatch')
      : project?.binding === 'needs_repair'
        ? t('personal_assistant.project.binding_unavailable')
        : unavailable
          ? t('personal_assistant.project.scope_blocked')
          : undefined
  const empty = data && !data.entries.length && !data.work.length
  const select = (item?: WorkCardData) => {
    setSelected(item)
    setSubmissionError(undefined)
  }
  const preview = (ref?: string) => {
    setWorkOpen(false)
    void navigate({ to: '/app/personal-assistant', search: ref ? { workRef: ref } : {}, replace: true })
  }
  const submit: PersonalAssistantComposerProps['onSubmit'] = async (userMessageParts, options) => {
    if (blocked || !agent?.model) return false
    const reportError = (text: string, blockedRevision?: number) =>
      setSubmissionError({
        text,
        workspaceId: effectiveWorkspaceId,
        blockedRevision,
        workRef: selected?.workRef
      })
    setSubmissionError(undefined)
    try {
      const result = await ipcApi.request('ai.personal_assistant.submit', {
        userMessageParts,
        ...options,
        ...(workspaceId !== undefined && { workspaceId }),
        ...(selected && { workRef: selected.workRef, expectedRevision: selected.revision })
      })
      if (result.mode === 'blocked') {
        const scopedBlock =
          effectiveWorkspaceId !== undefined && (result.reason === 'paused' || result.reason === 'binding-unavailable')
        if (scopedBlock) {
          void refreshProjects()
          reportError(t('personal_assistant.project.scope_blocked'), project?.revision)
          return false
        }
        reportError(
          result.reason === 'attachment-unavailable'
            ? t('personal_assistant.file_unavailable')
            : result.reason === 'work-unavailable'
              ? t('personal_assistant.work.changed')
              : t('personal_assistant.send_error')
        )
        return false
      }
      setSelected((prev) => (prev === selected ? undefined : prev))
      return true
    } catch {
      reportError(t('personal_assistant.send_unknown'))
      return false
    } finally {
      void refetch()
    }
  }
  const selectModel = (
    <DefaultModelSelector
      model={model}
      providers={providers}
      filter={filter}
      placeholder={t('personal_assistant.select_model')}
      includeAgentOnlyModels
      className="max-w-60 rounded-full border-transparent bg-transparent"
      onSelect={(next) => {
        if (next) void updateModel({ agentId, modelId: next.id }, { showSuccessToast: false })
      }}
    />
  )
  if (error || agentError)
    return (
      <LoadError
        retry={() => {
          if (error) void refetch()
          if (agentError) void refetchAgent()
        }}
      />
    )
  if (!data || !agent) return <Loading />
  return (
    <>
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 px-4">
        <h1 className="truncate text-sm font-medium">{t('title.personal_assistant')}</h1>
        <div className="flex min-w-0 items-center gap-1">
          <ProjectScopePicker
            projects={projects}
            workspaceId={workspaceId}
            onChange={(next) => {
              setWorkspaceId(next)
              setSubmissionError(undefined)
            }}
          />
          <ProjectSettings
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            trigger={
              <Button
                variant="ghost"
                size="icon-navbar"
                aria-label={t('personal_assistant.project.settings')}
                className="shrink-0 text-muted-foreground">
                <FolderCog aria-hidden />
              </Button>
            }
          />
          {data.schedulingEnabled === true ? <PlansButton workspaceId={workspaceId} /> : null}
          <Tooltip content={t('personal_assistant.link.open')} asChild>
            <Button
              variant="ghost"
              size="icon-navbar"
              aria-label={t('personal_assistant.link.open')}
              onClick={() => setLinking(true)}
              className="text-muted-foreground">
              <Link2 />
            </Button>
          </Tooltip>
          {data.work.length ? (
            <Popover open={workOpen} onOpenChange={setWorkOpen}>
              <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" className="text-muted-foreground">
                  <ListChecks />
                  {t('personal_assistant.work.list')}
                  <span className="tabular-nums">{data.work.length}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="max-h-96 w-80 overflow-y-auto p-1.5">
                {data.work.map((work) => (
                  <Button
                    variant="ghost"
                    key={work.workRef}
                    className="flex h-auto w-full items-start justify-start gap-3 py-2"
                    onClick={() => preview(work.workRef)}>
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block truncate">{work.title}</span>
                      {work.workspaceId ? (
                        <span className="block truncate text-xs text-muted-foreground">
                          {workspaceLabels.get(work.workspaceId)}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-xs text-muted-foreground">{t(workStatusKeys[work.status])}</span>
                  </Button>
                ))}
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
      </header>
      {empty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-end gap-3 px-6 pb-6 text-center">
          <BotMessageSquare aria-hidden className="size-8 text-muted-foreground" />
          <h2 className="text-xl font-medium">{t('personal_assistant.welcome')}</h2>
          <p className="text-sm text-muted-foreground">{t('personal_assistant.welcome_hint')}</p>
        </div>
      ) : (
        <Timeline conversation={data} workspaceLabels={workspaceLabels} onContinue={select} onPreview={preview} />
      )}
      <div className="mx-auto w-full max-w-[52rem] shrink-0 px-3 pb-4">
        <PersonalAssistantApprovals onPreviewWork={preview} />
        {!agent.model ? (
          <p className="mb-2 text-center text-sm text-muted-foreground" role="status">
            {t('personal_assistant.model_required')}
          </p>
        ) : null}
        {blocked || message ? (
          <p role="alert" className="mb-2 text-center text-sm text-error">
            {blocked ?? message}
          </p>
        ) : null}
        <PersonalAssistantComposer
          onSubmit={submit}
          leftControls={selectModel}
          disabled={!agent.model || !!blocked}
          focusKey={selected ? selected.workRef + selected.revision : undefined}
          workspaceId={data?.schedulingEnabled && !selected && !blocked ? workspaceId : undefined}
          topContent={
            selected ? (
              <div className="mx-3 mt-2 flex items-center gap-2">
                <div className="min-w-0">
                  <span className="block truncate text-sm font-medium">{selected.title}</span>
                  {selected.workspaceId ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {workspaceLabels.get(selected.workspaceId)}
                    </span>
                  ) : null}
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t('personal_assistant.work.revision', { revision: selected.revision })}
                </span>
                <Tooltip content={t('personal_assistant.work.remove')} asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground"
                    aria-label={t('personal_assistant.work.remove')}
                    onClick={() => select()}>
                    <X />
                  </Button>
                </Tooltip>
              </div>
            ) : null
          }
        />
      </div>
      {empty ? <div className="flex-1" aria-hidden /> : null}
      {linking ? <LinkedConversations onClose={() => setLinking(false)} /> : null}
      {workRef ? (
        <WorkDetails
          work={detailWork}
          workspaceLabel={detailWork?.workspaceId ? workspaceLabels.get(detailWork.workspaceId) : undefined}
          onContinue={select}
          onClose={() => preview()}
        />
      ) : null}
    </>
  )
}

function Loading() {
  const { t } = useTranslation()
  return (
    <div className="m-auto text-sm text-muted-foreground" role="status">
      {t('common.loading')}
    </div>
  )
}

function LoadError({ retry }: { retry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="m-auto space-y-3 text-center" role="alert">
      <p>{t('personal_assistant.load_error')}</p>
      <Button variant="outline" onClick={retry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}

export default function PersonalAssistantPage() {
  const { data, error, mutate } = useSWR('pa-global-binding', () => dataApiService.post('/pa/scopes/ensure', {}), {
    shouldRetryOnError: false,
    revalidateOnFocus: false
  })
  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground"
      data-ui="personal-assistant.view">
      {error ? (
        <LoadError retry={() => void mutate()} />
      ) : data ? (
        <AssistantConversationView agentId={data.agentId} />
      ) : (
        <Loading />
      )}
    </section>
  )
}
